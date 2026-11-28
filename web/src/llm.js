/** Browser calls to the provider the user named. The key is not logged and is not sent anywhere else. */

import { PROVIDERS } from './settings.js';

function redact(message, key) {
  const text = String(message || '');
  return key ? text.split(key).join('***') : text;
}

function fail(error, key, hint) {
  const message = redact(error?.message || error, key);
  const extra = hint ? ` ${hint}` : '';
  return new Error(`${message}${extra}`);
}

const CORS_HINT = 'Запрос ушёл из браузера и не дошёл: у провайдера может не быть CORS. Gemini обычно отвечает со страницы. Ключ никуда, кроме этого API, не отправлялся.';

async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 400) };
  }
}

async function callGemini(prompt, settings) {
  const models = [];
  for (const name of [
    settings.model,
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
  ]) {
    if (name && !models.includes(name)) models.push(name);
  }
  let last = null;
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': settings.apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.7, responseMimeType: 'application/json' },
        }),
        signal: AbortSignal.timeout(45_000),
      });
      const data = await readJson(response);
      if (!response.ok) {
        const message = data.error?.message || data.raw || response.statusText;
        if (response.status === 400 || response.status === 401 || response.status === 403) {
          throw new Error(`Gemini ${response.status}: ${message}`);
        }
        last = new Error(`Gemini ${model}: ${response.status} ${message}`);
        continue;
      }
      const text = (data.candidates?.[0]?.content?.parts || []).map((part) => part.text || '').join('');
      if (text.trim()) return text;
      last = new Error(`Пустой ответ модели ${model}`);
    } catch (error) {
      const message = error?.message || '';
      if (/Gemini (400|401|403)/.test(message)) throw fail(error, settings.apiKey);
      last = error.name === 'TypeError' ? fail(error, settings.apiKey, CORS_HINT) : fail(error, settings.apiKey);
    }
  }
  throw last || new Error('Gemini не ответил');
}

async function callCompatible(baseUrl, prompt, settings) {
  const root = String(baseUrl || '').replace(/\/$/, '');
  const url = `${root}/chat/completions`;
  const send = async (body) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await readJson(response);
    return { response, data };
  };
  const body = {
    model: settings.model || 'gpt-4o-mini',
    temperature: 0.7,
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' },
  };
  try {
    let { response, data } = await send(body);
    if (response.status === 400 && /response_format|json_object/i.test(JSON.stringify(data))) {
      delete body.response_format;
      ({ response, data } = await send(body));
    }
    if (!response.ok) {
      const message = data.error?.message || data.raw || response.statusText;
      throw new Error(`${response.status}: ${message}`);
    }
    const text = data.choices?.[0]?.message?.content || '';
    if (!text.trim()) throw new Error('Пустой ответ модели');
    return text;
  } catch (error) {
    if (error.name === 'TypeError') throw fail(error, settings.apiKey, CORS_HINT);
    throw fail(error, settings.apiKey);
  }
}

export async function callLlm(prompt, settings) {
  if (!settings?.apiKey) {
    throw new Error('Вставьте свой ключ в настройках. Он хранится только в этом браузере.');
  }
  if (settings.provider === 'groq') {
    return callCompatible('https://api.groq.com/openai/v1', prompt, {
      ...settings,
      model: settings.model || PROVIDERS.groq.defaultModel,
    });
  }
  if (settings.provider === 'openai') {
    return callCompatible(settings.baseUrl || PROVIDERS.openai.defaultBase, prompt, settings);
  }
  return callGemini(prompt, settings);
}
