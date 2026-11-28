/** API keys live only in localStorage. Nothing here is sent except to the provider the user picks. */

const STORAGE_KEY = 'klypix.studio.settings.v1';

export const PROVIDERS = {
  gemini: {
    label: 'Gemini',
    defaultModel: 'gemini-2.5-flash',
    needsBase: false,
  },
  groq: {
    label: 'Groq',
    defaultModel: 'llama-3.3-70b-versatile',
    needsBase: false,
  },
  openai: {
    label: 'OpenAI-совместимый',
    defaultModel: 'gpt-4o-mini',
    needsBase: true,
    defaultBase: 'https://api.openai.com/v1',
  },
};

export function defaultSettings() {
  return {
    provider: 'gemini',
    apiKey: '',
    model: PROVIDERS.gemini.defaultModel,
    baseUrl: PROVIDERS.openai.defaultBase,
    clipLanguage: 'ru',
    whisperModel: 'tiny',
  };
}

export function loadSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') return defaultSettings();
    return { ...defaultSettings(), ...parsed };
  } catch {
    return defaultSettings();
  }
}

export function saveSettings(settings) {
  const next = { ...defaultSettings(), ...settings };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}
