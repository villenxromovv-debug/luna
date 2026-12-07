import '@fontsource/inter/400.css';
import '@fontsource/inter/700.css';
import '@fontsource/sora/600.css';
import '@fontsource/sora/700.css';
import './styles.css';

import { logout, session } from './auth.js';
import { decodeAudioFile } from './audio.js';
import { drawCrop, seekVideo, targetSize } from './crop.js';
import { deleteProject, listProjects, loadMedia, saveProject } from './db.js';
import { exportMp4 } from './export.js';
import { detectFace } from './face.js';
import { getHighlights } from './highlights.js';
import { callLlm } from './llm.js';
import { fetchYouTubePreview } from './oembed.js';
import { extensionReady, extensionVersion, fetchLink, pingExtension } from './link.js';
import { browserKind, createTutorial, EXAMPLE_LINK, markExtensionSeen, OFFER_KEY, offerDismissed, runExtensionOffer, storeUrl } from './onboarding.js';
import { loadSettings, PROVIDERS, saveSettings } from './settings.js';
import { buildScreens, drawScreen, screenAt, STYLE_LABELS } from './subtitles.js';
import { formatTimecode, parseTimecode } from './time.js';
import { transcribeFile } from './transcribe.js';

const els = {
  video: document.getElementById('source'),
  canvas: document.getElementById('preview'),
  file: document.getElementById('file'),
  editor: document.getElementById('editor'),
  status: document.getElementById('status'),
  log: document.getElementById('log'),
  transcript: document.getElementById('transcript'),
  highlights: document.getElementById('highlights'),
  download: document.getElementById('download'),
};

const state = {
  file: null,
  url: '',
  audioBuffer: null,
  duration: 0,
  trimStart: 0,
  trimEnd: 0,
  aspect: '9:16',
  crop: 'center',
  style: 'classic',
  language: 'ru',
  segments: [],
  screens: [],
  highlights: [],
  faceBias: null,
  projectId: null,
  name: 'Клип',
  busy: false,
  settings: loadSettings(),
};

document.body.dataset.isolated = window.crossOriginIsolated ? 'yes' : 'no';
document.getElementById('isolation').textContent = window.crossOriginIsolated
  ? 'Изоляция включена: ffmpeg.wasm может работать в несколько потоков.'
  : 'Изоляция ещё не включилась. На GitHub Pages её ставит service worker — обновите страницу, если ffmpeg не стартует.';

function log(line) {
  if (!line) return;
  els.log.textContent = `${els.log.textContent}${els.log.textContent ? '\n' : ''}${line}`.slice(-4000);
}

function setStatus(text, phase) {
  els.status.textContent = text;
  if (phase) document.body.dataset.phase = phase;
}

function show(view) {
  for (const id of ['studio', 'projects', 'settings']) {
    document.getElementById(`view-${id}`).hidden = id !== view;
    document.getElementById(`tab-${id}`).setAttribute('aria-selected', id === view ? 'true' : 'false');
  }
  if (view === 'projects') renderProjects();
  if (view === 'settings') fillSettings();
}

function resizeCanvas() {
  const { w, h } = targetSize(state.aspect);
  if (els.canvas.width !== w || els.canvas.height !== h) {
    els.canvas.width = w;
    els.canvas.height = h;
  }
}

function draw() {
  if (!state.file || !els.video.videoWidth) return;
  resizeCanvas();
  const ctx = els.canvas.getContext('2d');
  drawCrop(ctx, els.video, state.crop, state.crop === 'face' ? state.faceBias : null);
  const time = els.video.currentTime || 0;
  drawScreen(ctx, els.canvas.width, els.canvas.height, screenAt(state.screens, time), state.style, time);
  document.getElementById('clock').textContent = `${formatTimecode(time)} / ${formatTimecode(state.duration)}`;
}

function loop() {
  if (state.file && !els.video.paused && els.video.currentTime >= state.trimEnd) {
    els.video.pause();
  }
  draw();
  requestAnimationFrame(loop);
}

function syncTrimInputs() {
  document.getElementById('trim-start').value = formatTimecode(state.trimStart);
  document.getElementById('trim-end').value = formatTimecode(state.trimEnd);
  const start = document.getElementById('range-start');
  const end = document.getElementById('range-end');
  start.max = String(state.duration || 1);
  end.max = String(state.duration || 1);
  start.value = String(state.trimStart);
  end.value = String(state.trimEnd);
}

function applyTrim(start, end) {
  const duration = state.duration || 0;
  let nextStart = Math.max(0, Math.min(start, duration));
  let nextEnd = Math.max(0, Math.min(end, duration));
  if (nextEnd < nextStart + 0.1) nextEnd = Math.min(duration, nextStart + 0.1);
  state.trimStart = nextStart;
  state.trimEnd = nextEnd;
  syncTrimInputs();
}

function rebuildScreens() {
  state.screens = buildScreens(state.segments, state.style);
  draw();
}

function renderTranscript() {
  els.transcript.innerHTML = '';
  state.segments.forEach((segment, index) => {
    const row = document.createElement('label');
    row.className = 'seg';
    const time = document.createElement('span');
    time.textContent = formatTimecode(segment.start);
    const input = document.createElement('input');
    input.value = segment.text;
    input.setAttribute('aria-label', `Реплика ${index + 1}`);
    input.addEventListener('input', () => {
      segment.text = input.value;
      segment.words = null;
      rebuildScreens();
    });
    row.append(time, input);
    els.transcript.append(row);
  });
}

function renderHighlights() {
  els.highlights.innerHTML = '';
  for (const item of state.highlights) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `${item.score} · ${formatTimecode(item.start_time)}–${formatTimecode(item.end_time)} · ${item.title}`;
    button.addEventListener('click', () => {
      applyTrim(item.start_time, item.end_time);
      seekVideo(els.video, item.start_time);
    });
    const caption = document.createElement('p');
    caption.textContent = item.caption || '';
    li.append(button, caption);
    els.highlights.append(li);
  }
}

async function loadFile(file) {
  if (!file) return;
  if (state.url) URL.revokeObjectURL(state.url);
  state.file = file;
  state.name = file.name.replace(/\.[^.]+$/, '') || 'Клип';
  state.projectId = state.projectId || crypto.randomUUID();
  state.url = URL.createObjectURL(file);
  state.segments = [];
  state.screens = [];
  state.highlights = [];
  state.audioBuffer = null;
  els.editor.hidden = false;
  els.download.hidden = true;
  setStatus(`Файл «${file.name}» открыт локально.`, 'ready');
  els.video.src = state.url;
  await new Promise((resolve, reject) => {
    els.video.onloadedmetadata = () => resolve();
    els.video.onerror = () => reject(new Error('Браузер не открыл этот файл'));
  });
  state.duration = els.video.duration || 0;
  applyTrim(0, state.duration);
  draw();
  linkState('');
  tutorial?.editorShown();
  decodeAudioFile(file).then((buffer) => {
    state.audioBuffer = buffer;
    log('Звук декодирован в браузере.');
  }).catch((error) => log(`Звук не декодировался: ${error.message}`));
}

function projectRecord() {
  return {
    id: state.projectId,
    name: state.name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceName: state.file?.name || state.name,
    duration: state.duration,
    trimStart: state.trimStart,
    trimEnd: state.trimEnd,
    aspect: state.aspect,
    crop: state.crop,
    style: state.style,
    language: state.language,
    segments: state.segments,
    highlights: state.highlights,
  };
}

async function persist() {
  if (!state.file || !state.projectId) return;
  await saveProject(projectRecord(), state.file);
}

async function renderProjects() {
  const root = document.getElementById('projects');
  root.innerHTML = '';
  const rows = await listProjects();
  if (!rows.length) {
    root.textContent = 'Пока пусто. Откройте видео в студии и нажмите «Сохранить проект».';
    return;
  }
  for (const project of rows) {
    const card = document.createElement('article');
    card.className = 'project';
    const text = document.createElement('div');
    text.innerHTML = `<strong>${escapeHtml(project.name || 'Проект')}</strong><div>${escapeHtml(project.sourceName || '')}</div>`;
    const actions = document.createElement('div');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn secondary';
    open.textContent = 'Открыть';
    open.addEventListener('click', () => openProject(project));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn secondary';
    remove.textContent = 'Удалить';
    remove.addEventListener('click', async () => {
      await deleteProject(project.id);
      renderProjects();
    });
    actions.append(open, remove);
    card.append(text, actions);
    root.append(card);
  }
}

async function openProject(project) {
  const blob = await loadMedia(project.id);
  if (!blob) {
    setStatus('Видео проекта не найдено в этом браузере.', 'error');
    show('studio');
    return;
  }
  state.projectId = project.id;
  await loadFile(new File([blob], project.sourceName || 'video.mp4', { type: blob.type || 'video/mp4' }));
  state.aspect = project.aspect || state.aspect;
  state.crop = project.crop || state.crop;
  state.style = project.style || state.style;
  state.language = project.language || state.language;
  state.segments = project.segments || [];
  state.highlights = project.highlights || [];
  document.getElementById('lang').value = state.language;
  applyTrim(project.trimStart || 0, project.trimEnd || state.duration);
  press('[data-aspect]', state.aspect, 'aspect');
  press('[data-crop]', state.crop, 'crop');
  press('[data-style]', state.style, 'style');
  rebuildScreens();
  renderTranscript();
  renderHighlights();
  show('studio');
  setStatus('Проект открыт с диска браузера.', 'ready');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function press(selector, value, attr) {
  document.querySelectorAll(selector).forEach((button) => {
    button.setAttribute('aria-pressed', button.dataset[attr] === value ? 'true' : 'false');
  });
}

function fillSettings() {
  const settings = state.settings;
  document.getElementById('set-provider').value = settings.provider;
  document.getElementById('set-key').value = settings.apiKey;
  document.getElementById('set-model').value = settings.model;
  document.getElementById('set-base').value = settings.baseUrl;
  document.getElementById('set-lang').value = settings.clipLanguage;
  document.getElementById('set-base-row').hidden = settings.provider !== 'openai';
}

function readSettingsForm() {
  const provider = document.getElementById('set-provider').value;
  const known = Object.values(PROVIDERS).map((item) => item.defaultModel);
  let model = document.getElementById('set-model').value.trim();
  if (!model || known.includes(model)) model = PROVIDERS[provider].defaultModel;
  return saveSettings({
    ...state.settings,
    provider,
    apiKey: document.getElementById('set-key').value.trim(),
    model,
    baseUrl: document.getElementById('set-base').value.trim() || PROVIDERS.openai.defaultBase,
    clipLanguage: document.getElementById('set-lang').value,
    whisperModel: document.getElementById('whisper').value,
  });
}

async function onTranscribe() {
  if (!state.file || state.busy) return;
  state.busy = true;
  setStatus('Расшифровка на устройстве…', 'transcribing');
  try {
    const result = await transcribeFile({
      file: state.file,
      audioBuffer: state.audioBuffer,
      start: state.trimStart,
      end: state.trimEnd,
      language: state.language,
      model: document.getElementById('whisper').value,
      onProgress: (progress) => {
        const ratio = progress.ratio != null ? ` ${Math.round(progress.ratio * 100)}%` : '';
        setStatus(`${progress.detail || 'Расшифровка'}${ratio}`, 'transcribing');
      },
      onLog: log,
    });
    state.segments = result.segments;
    rebuildScreens();
    renderTranscript();
    setStatus(result.text ? `Готово (${result.device}, ${result.via}).` : 'Модель не разобрала речь.', result.text ? 'transcribed' : 'error');
    log(result.text);
    await persist().catch((error) => log(error.message));
  } catch (error) {
    setStatus(error.message, 'error');
    log(error.message);
  } finally {
    state.busy = false;
  }
}

async function onFind() {
  if (state.busy) return;
  if (!state.segments.length) {
    setStatus('Сначала расшифруйте фрагмент.', 'error');
    return;
  }
  state.busy = true;
  setStatus('Модель выбирает клипы…', 'highlights');
  try {
    const count = Math.max(1, Math.min(8, Number(document.getElementById('clip-count').value) || 3));
    const result = await getHighlights({
      segments: state.segments,
      duration: state.duration,
    }, {
      numClips: count,
      clipLanguage: state.settings.clipLanguage || state.language,
      context: { title: state.name },
      llm: (prompt) => callLlm(prompt, state.settings),
    });
    state.highlights = result.highlights;
    renderHighlights();
    setStatus(result.highlights.length ? `Нашла ${result.highlights.length} клип(ов).` : 'Модель не выбрала ни одного отрезка.', 'ready');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    state.busy = false;
  }
}

async function onExport() {
  if (!state.file || state.busy) return;
  state.busy = true;
  setStatus('Собираю MP4…', 'exporting');
  try {
    await document.fonts.ready;
    if (state.crop === 'face') await sampleFace();
    const blob = await exportMp4({
      video: els.video,
      file: state.file,
      audioBuffer: state.audioBuffer,
      trimStart: state.trimStart,
      trimEnd: state.trimEnd,
      aspect: state.aspect,
      cropMode: state.crop,
      faceBias: state.faceBias,
      style: state.style,
      segments: state.segments,
      onProgress: (ratio) => setStatus(`Кадр ${Math.round(ratio * 100)}%`, 'exporting'),
      onLog: log,
    });
    const name = `${state.name || 'klypix'}.mp4`.replace(/[^\w.\-а-яё ]+/gi, '_');
    const url = URL.createObjectURL(blob);
    els.download.href = url;
    els.download.download = name;
    els.download.hidden = false;
    els.download.textContent = `Скачать ${name}`;
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setStatus(`MP4 готов, ${Math.round(blob.size / 1024)} КБ. Файл скачан, на сервер он не уходил.`, 'exported');
  } catch (error) {
    setStatus(error.message, 'error');
    log(error.stack || error.message);
  } finally {
    state.busy = false;
  }
}

async function sampleFace() {
  const note = document.getElementById('face-note');
  const mid = (state.trimStart + state.trimEnd) / 2;
  await seekVideo(els.video, mid);
  try {
    state.faceBias = await detectFace(els.video);
    note.hidden = false;
    note.textContent = state.faceBias
      ? 'Лицо найдено, кадр сдвинут к нему.'
      : 'Лицо в кадре не нашлось, остаётся центр.';
  } catch (error) {
    state.faceBias = null;
    note.hidden = false;
    note.textContent = `Детектор лица недоступен (${error.message}). Кадр по центру.`;
  }
}

const KIND = browserKind(navigator.userAgent, navigator.maxTouchPoints);
const STORE_URL = storeUrl(KIND, globalThis.KLYPIX_SITE_CONFIG || {});
const CAN_EXT = Boolean(STORE_URL); // расширение есть в каталоге для этого браузера
const LINK_SERVER = (globalThis.KLYPIX_SITE_CONFIG?.LINK_SERVER || '').replace(/\/$/, '');
let tutorial = null;

function setExtension(ver) {
  document.body.dataset.ext = ver ? 'yes' : 'no';
  markExtensionSeen(ver);
  document.getElementById('ext-notice').hidden = Boolean(ver) || !CAN_EXT;
}

// Строка под полем ссылки: прогресс, ошибка и (только при ошибке) запасной путь с файлом.
function linkState(text, failed = false) {
  const box = document.getElementById('link-state');
  box.hidden = !text;
  box.dataset.state = failed ? 'error' : 'busy';
  document.getElementById('link-msg').textContent = text;
  document.getElementById('link-fallback').hidden = !failed;
  document.getElementById('ext-fallback').hidden = !(failed && CAN_EXT && !extensionVersion());
}

// После входа: Firefox (и Edge, когда появится в каталоге) видит лёгкую карточку расширения, остальные — сразу обучение.
async function onboarding({ force = false } = {}) {
  if (!CAN_EXT || extensionVersion() || (!force && offerDismissed())) return;
  tutorial?.pause();
  const how = await runExtensionOffer({ kind: KIND, url: STORE_URL, ping: pingExtension, version: extensionVersion });
  setExtension(extensionVersion());
  document.body.dataset.offer = how;
}

async function openLink(url) {
  if (!url) return;
  tutorial?.linkStarted();
  linkState('Скачиваю видео…');
  try {
    const { file, via } = await fetchLink(url, {
      server: LINK_SERVER,
      onProgress: (p) => {
        if (p.stage === 'download' && p.total) linkState(`Скачиваю видео: ${Math.round((p.loaded / p.total) * 100)}%`);
        if (p.stage === 'mux') linkState('Склеиваю видео и звук…');
      },
    });
    await loadFile(file);
    log(via === 'extension' ? 'Видео скачано расширением с вашего устройства.' : 'Видео скачано через сервер Klypix.');
  } catch (error) {
    linkState(`Не получилось скачать видео: ${error.message}.`, true);
    tutorial?.linkFailed();
  }
}

function bind() {
  document.getElementById('logout').onclick = () => {
    logout();
    window.location.replace('/');
  };
  const pending = sessionStorage.getItem('klypix_pending_link');
  if (pending) {
    const link = document.getElementById('link');
    link.value = pending;
    sessionStorage.removeItem('klypix_pending_link');
  }
  const fromQuery = new URLSearchParams(location.search).get('src');
  if (fromQuery) document.getElementById('link').value = fromQuery;
  const params = new URLSearchParams(location.search);
  tutorial = createTutorial({ editorReady: () => !els.editor.hidden });
  extensionReady(1200).then(async (ver) => {
    // ?welcome=1 и ?ext=installed убираем только сейчас: coi-serviceworker может перезагрузить страницу раньше.
    if (params.has('welcome') || params.has('ext')) {
      params.delete('welcome');
      params.delete('ext');
      const qs = params.toString();
      history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
    }
    setExtension(ver);
    await onboarding();
    const link = document.getElementById('link');
    const value = link.value.trim();
    if (value) {
      tutorial.start();
      openLink(value);
    } else if (tutorial.start()) {
      link.value = EXAMPLE_LINK;
    }
  });
  document.getElementById('tab-studio').onclick = () => show('studio');
  document.getElementById('tab-projects').onclick = () => show('projects');
  document.getElementById('tab-settings').onclick = () => show('settings');
  for (const btn of document.querySelectorAll('.example')) {
    btn.onclick = () => {
      document.getElementById('link').value = btn.dataset.sample;
      openLink(btn.dataset.sample);
    };
  }
  for (const btn of document.querySelectorAll('.open-onboard')) {
    btn.onclick = async () => {
      try { localStorage.removeItem(OFFER_KEY); } catch { /* приватный режим */ }
      await onboarding({ force: true });
      tutorial.resume();
    };
  }
  document.getElementById('file-fallback').onclick = () => els.file.click();
  document.getElementById('link').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') openLink(event.target.value.trim());
  });
  els.file.addEventListener('change', () => {
    loadFile(els.file.files?.[0]).catch((error) => setStatus(error.message, 'error'));
  });
  document.getElementById('link-btn').onclick = () => openLink(document.getElementById('link').value.trim());
  document.getElementById('link-preview')?.addEventListener('click', async () => {
    const box = document.getElementById('oembed');
    const preview = await fetchYouTubePreview(document.getElementById('link').value);
    box.hidden = false;
    if (preview.error) {
      box.textContent = preview.error;
      return;
    }
    box.innerHTML = '';
    if (preview.thumbnail) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = preview.thumbnail;
      box.append(img);
    }
    const text = document.createElement('div');
    text.innerHTML = `<strong>${escapeHtml(preview.title)}</strong><div>${escapeHtml(preview.author)}</div>`;
    box.append(text);
  });
  document.getElementById('play').onclick = async () => {
    if (!state.file) return;
    if (!els.video.paused) {
      els.video.pause();
      return;
    }
    if (els.video.currentTime < state.trimStart || els.video.currentTime >= state.trimEnd - 0.05) {
      await seekVideo(els.video, state.trimStart);
    }
    await els.video.play();
  };
  document.getElementById('range-start').addEventListener('input', (event) => {
    applyTrim(Number(event.target.value), state.trimEnd);
    seekVideo(els.video, state.trimStart);
  });
  document.getElementById('range-end').addEventListener('input', (event) => {
    applyTrim(state.trimStart, Number(event.target.value));
  });
  document.getElementById('trim-start').addEventListener('change', (event) => {
    const value = parseTimecode(event.target.value);
    if (value == null) return;
    applyTrim(value, state.trimEnd);
    seekVideo(els.video, state.trimStart);
  });
  document.getElementById('trim-end').addEventListener('change', (event) => {
    const value = parseTimecode(event.target.value);
    if (value == null) return;
    applyTrim(state.trimStart, value);
  });
  document.getElementById('aspects').onclick = (event) => {
    const aspect = event.target.dataset?.aspect;
    if (!aspect) return;
    state.aspect = aspect;
    press('[data-aspect]', aspect, 'aspect');
    draw();
  };
  document.getElementById('crops').onclick = async (event) => {
    const crop = event.target.dataset?.crop;
    if (!crop) return;
    state.crop = crop;
    press('[data-crop]', crop, 'crop');
    if (crop === 'face' && state.file) await sampleFace();
    draw();
  };
  const styles = document.getElementById('styles');
  for (const [name, label] of Object.entries(STYLE_LABELS)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.style = name;
    button.textContent = label;
    button.setAttribute('aria-pressed', name === state.style ? 'true' : 'false');
    button.addEventListener('click', () => {
      state.style = name;
      press('[data-style]', name, 'style');
      rebuildScreens();
    });
    styles.append(button);
  }
  document.getElementById('lang').onchange = (event) => { state.language = event.target.value; };
  document.getElementById('transcribe').onclick = () => onTranscribe();
  document.getElementById('find').onclick = () => onFind();
  document.getElementById('export').onclick = () => onExport();
  document.getElementById('save').onclick = async () => {
    try {
      await persist();
      setStatus('Проект сохранён в IndexedDB этого браузера.', 'saved');
    } catch (error) {
      setStatus(error.message, 'error');
    }
  };
  document.getElementById('set-provider').onchange = () => {
    const provider = document.getElementById('set-provider').value;
    document.getElementById('set-model').value = PROVIDERS[provider].defaultModel;
    document.getElementById('set-base-row').hidden = provider !== 'openai';
  };
  document.getElementById('settings-form').addEventListener('submit', (event) => {
    event.preventDefault();
    state.settings = readSettingsForm();
    state.language = state.settings.clipLanguage;
    document.getElementById('lang').value = state.language;
    setStatus('Ключ сохранён только в этом браузере.', 'ready');
    show('studio');
  });
  state.language = state.settings.clipLanguage || 'ru';
  document.getElementById('lang').value = state.language;
  document.getElementById('whisper').value = state.settings.whisperModel || 'tiny';
}

if (!session()) {
  window.location.replace('/?auth=1');
} else {
  bind();
  requestAnimationFrame(loop);
  const who = session()?.email ? ` Вы вошли как ${session().email}.` : '';
  if (who) log(who.trim());
}
