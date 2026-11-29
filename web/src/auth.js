/**
 * Client-side accounts for the static site.
 * AUTH_API in site-config.js: вход через Worker klypix-auth (Google, Telegram, код из письма, Turnstile).
 * Иначе Supabase Auth (SUPABASE_URL и SUPABASE_ANON_KEY) или локальный аккаунт с PBKDF2 в localStorage.
 */

const ACCOUNTS_KEY = 'klypix.accounts.v1';
const SESSION_KEY = 'klypix.session.v1';
const MIN_PASSWORD = 10;

function browserStorage() {
  const storage = globalThis.localStorage;
  if (!storage) throw new Error('В этом браузере нельзя сохранить аккаунт');
  return storage;
}

export function siteConfig() {
  const raw = globalThis.KLYPIX_SITE_CONFIG || {};
  return {
    url: String(raw.SUPABASE_URL || '').trim().replace(/\/$/, ''),
    anonKey: String(raw.SUPABASE_ANON_KEY || '').trim(),
    authApi: String(raw.AUTH_API || '').trim().replace(/\/$/, ''),
  };
}

export function usesSupabase() {
  const config = siteConfig();
  return Boolean(config.url && config.anonKey);
}

export function session() {
  try {
    const raw = browserStorage().getItem(SESSION_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data?.email && !data?.id) return null;
    if (data.expiresAt && Date.now() > data.expiresAt) {
      browserStorage().removeItem(SESSION_KEY);
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function logout() {
  try {
    browserStorage().removeItem(SESSION_KEY);
  } catch {
    /* private mode */
  }
}

function validateEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new Error('Введите почту, например name@example.com');
  }
  return value;
}

function validatePassword(password, confirm) {
  const pass = String(password || '');
  if (pass.length < MIN_PASSWORD) throw new Error('Пароль должен быть не короче 10 символов');
  if (confirm != null && pass !== String(confirm)) throw new Error('Пароли не совпадают');
  return pass;
}

function hex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(value) {
  const out = new Uint8Array(value.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
  return diff === 0;
}

async function pbkdf2(password, salt) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

function readAccounts() {
  try {
    return JSON.parse(browserStorage().getItem(ACCOUNTS_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveSession(data) {
  browserStorage().setItem(SESSION_KEY, JSON.stringify(data));
  return data;
}

async function localRegister(email, password) {
  const accounts = readAccounts();
  if (accounts[email]) throw new Error('Такая почта уже зарегистрирована. Войдите.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt);
  accounts[email] = { salt: hex(salt), hash: hex(hash) };
  browserStorage().setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
  return saveSession({ email, provider: 'local' });
}

async function localLogin(email, password) {
  const row = readAccounts()[email];
  if (!row) throw new Error('Неверная почта или пароль');
  const hash = await pbkdf2(password, fromHex(row.salt));
  if (!equalBytes(hash, fromHex(row.hash))) throw new Error('Неверная почта или пароль');
  return saveSession({ email, provider: 'local' });
}

async function supabaseFetch(path, body) {
  const { url, anonKey } = siteConfig();
  const response = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`,
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.error_description || data.msg || data.message || data.error || response.statusText;
    throw new Error(typeof message === 'string' ? message : 'Supabase отклонил запрос');
  }
  return data;
}

function sessionFromSupabase(data, email) {
  const token = data.access_token || data.session?.access_token;
  if (!token) return null;
  const expiresIn = Number(data.expires_in || data.session?.expires_in || 3600);
  return saveSession({
    email: data.user?.email || data.session?.user?.email || email,
    provider: 'supabase',
    accessToken: token,
    refreshToken: data.refresh_token || data.session?.refresh_token || '',
    expiresAt: Date.now() + expiresIn * 1000,
  });
}

export async function register({ email, password, passwordConfirm }) {
  const mail = validateEmail(email);
  const pass = validatePassword(password, passwordConfirm);
  if (usesSupabase()) {
    const data = await supabaseFetch('/auth/v1/signup', { email: mail, password: pass });
    const saved = sessionFromSupabase(data, mail);
    if (!saved) {
      const error = new Error('Аккаунт создан. Подтвердите почту по письму, затем войдите.');
      error.code = 'confirm-email';
      throw error;
    }
    return saved;
  }
  return localRegister(mail, pass);
}

export async function login({ email, password }) {
  const mail = validateEmail(email);
  const pass = validatePassword(password, null);
  if (usesSupabase()) {
    const data = await supabaseFetch('/auth/v1/token?grant_type=password', { email: mail, password: pass });
    const saved = sessionFromSupabase(data, mail);
    if (!saved) throw new Error('Supabase не выдал сессию');
    return saved;
  }
  return localLogin(mail, pass);
}

export function studioPath() {
  return '/studio/';
}

function goStudio(mode) {
  // После регистрации студия один раз предложит поставить расширение (если его нет).
  window.location.assign(mode === 'register' ? `${studioPath()}?welcome=1` : studioPath());
}

/* ---------- Вход через Worker klypix-auth ---------- */

export function usesAuthApi() {
  return Boolean(siteConfig().authApi);
}

async function apiFetch(path, body) {
  const { authApi } = siteConfig();
  let response;
  try {
    response = await fetch(`${authApi}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Нет связи с сервером входа. Проверьте интернет и попробуйте ещё раз.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'Не удалось войти, попробуйте ещё раз');
    error.code = data.code || '';
    throw error;
  }
  return data;
}

let configPromise = null;
export function authConfig() {
  if (!configPromise) {
    configPromise = apiFetch('/config').catch(() => ({ turnstileSitekey: '', googleClientId: '', telegramBotId: '', email: true }));
  }
  return configPromise;
}

export function saveApiSession(data) {
  return saveSession({
    id: data.user.id,
    email: data.user.email || '',
    name: data.user.name || '',
    provider: data.user.provider,
    accessToken: data.token,
    expiresAt: data.expiresAt,
  });
}

function finish(data) {
  saveApiSession(data);
  goStudio(data.created ? 'register' : 'login');
}

export async function startEmail(email, turnstile) {
  return apiFetch('/email/start', { email: validateEmail(email), turnstile });
}

export async function verifyEmail(email, code) {
  return apiFetch('/email/verify', { email: validateEmail(email), code: String(code || '').replace(/\D/g, '') });
}

const scripts = {};
function loadScript(src) {
  if (!scripts[src]) {
    scripts[src] = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = true;
      el.onload = resolve;
      el.onerror = () => reject(new Error('script'));
      document.head.append(el);
    });
  }
  return scripts[src];
}

function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function googleRedirectUri() {
  return `${window.location.origin}/login/`;
}

export function googleAuthUrl(clientId, nonce, state) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: googleRedirectUri(),
    response_type: 'id_token',
    scope: 'openid email profile',
    nonce,
    state,
    prompt: 'select_account',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

function startGoogle(config) {
  const nonce = randomToken();
  const state = randomToken();
  sessionStorage.setItem('klypix_google', JSON.stringify({ nonce, state }));
  window.location.assign(googleAuthUrl(config.googleClientId, nonce, state));
}

async function finishGoogleRedirect(status) {
  const hash = new URLSearchParams(window.location.hash.slice(1));
  if (!hash.get('id_token') && !hash.get('error')) return false;
  history.replaceState(null, '', window.location.pathname);
  let saved = {};
  try {
    saved = JSON.parse(sessionStorage.getItem('klypix_google') || '{}');
  } catch {
    /* ignore */
  }
  sessionStorage.removeItem('klypix_google');
  if (hash.get('error')) {
    setStatus(status, 'Вход через Google отменён.', true);
    return true;
  }
  if (!saved.state || saved.state !== hash.get('state')) {
    setStatus(status, 'Google вернул неожиданный ответ. Попробуйте ещё раз.', true);
    return true;
  }
  setStatus(status, 'Входим через Google…');
  try {
    finish(await apiFetch('/google', { idToken: hash.get('id_token'), nonce: saved.nonce }));
  } catch (error) {
    setStatus(status, error.message, true);
  }
  return true;
}

function startTelegram(config, status) {
  const login = window.Telegram?.Login;
  if (!login) {
    setStatus(status, 'Telegram не загрузился. Обновите страницу или войдите по почте.', true);
    return;
  }
  login.auth({ bot_id: config.telegramBotId, request_access: false, lang: 'ru' }, async (user) => {
    if (!user) {
      setStatus(status, 'Вход через Telegram отменён.', true);
      return;
    }
    setStatus(status, 'Входим через Telegram…');
    try {
      finish(await apiFetch('/telegram', { user }));
    } catch (error) {
      setStatus(status, error.message, true);
    }
  });
}

function setStatus(el, text, isError = false) {
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-error', Boolean(isError && text));
}

const ICON_GOOGLE = '<svg viewBox="0 0 18 18" aria-hidden="true" width="18" height="18"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92a8.78 8.78 0 0 0 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.32A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72a5.41 5.41 0 0 1 0-3.44V4.96H.96a9 9 0 0 0 0 8.08l3.01-2.32z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.59A9 9 0 0 0 .96 4.96l3.01 2.32C4.68 5.16 6.66 3.58 9 3.58z"/></svg>';
const ICON_TELEGRAM = '<svg viewBox="0 0 24 24" aria-hidden="true" width="20" height="20"><circle cx="12" cy="12" r="12" fill="#2AABEE"/><path fill="#fff" d="M5.43 11.87c3.5-1.52 5.83-2.53 7-3.02 3.33-1.39 4.03-1.63 4.48-1.64.1 0 .32.02.46.14.12.1.15.23.17.32.01.1.03.3.01.46-.18 1.9-.96 6.5-1.36 8.62-.17.9-.5 1.2-.82 1.23-.7.06-1.22-.46-1.9-.9-1.05-.7-1.64-1.12-2.66-1.8-1.18-.77-.41-1.2.26-1.9.18-.18 3.24-2.97 3.3-3.22 0-.03.01-.15-.06-.21s-.17-.04-.25-.02c-.1.02-1.79 1.14-5.06 3.35-.48.33-.91.49-1.3.48-.43-.01-1.25-.24-1.86-.44-.75-.24-1.35-.37-1.3-.79.03-.22.33-.44.89-.66z"/></svg>';

const STYLE = `
.kx-auth{display:grid;gap:24px;max-width:480px}
.kx-auth[hidden],.kx-auth [hidden]{display:none!important}
.kx-providers{display:grid;grid-template-columns:1fr;gap:12px}
.kx-btn{width:100%;justify-self:stretch;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 16px;border:1px solid var(--border-strong,rgba(255,255,255,.16));border-radius:var(--r-md,8px);background:transparent;color:var(--text,#fcfdff);font:inherit;font-size:14px;font-weight:500;line-height:1;cursor:pointer;transition:background-color var(--dur-fast,120ms) var(--ease,ease),border-color var(--dur-fast,120ms) var(--ease,ease)}
.kx-btn{min-height:48px!important;font-size:15px!important;gap:12px!important}
.kx-btn:hover:not([disabled]){background:var(--surface-2,#101012)}
.kx-btn[disabled]{cursor:default;opacity:.6}
.kx-btn[aria-busy="true"]{opacity:.75}
.kx-btn svg{flex:none}
.kx-or{display:flex;align-items:center;gap:12px;font-size:13px;color:var(--muted,#a1a4a5)}
.kx-or::before,.kx-or::after{content:"";flex:1;height:1px;background:var(--border,rgba(255,255,255,.08))}
.kx-form{display:grid;gap:16px;margin:0}
.kx-form label{display:block;margin:0 0 8px;font-size:14px;color:var(--text-2,rgba(252,253,255,.86))}
.kx-form input{width:100%;min-height:44px;padding:0 16px;border:1px solid var(--border-strong,rgba(255,255,255,.16));border-radius:var(--r-md,8px);background:var(--bg,#000);color:var(--text,#fcfdff);font:inherit;font-size:16px}
.kx-form input:focus{border-color:var(--text,#fcfdff);outline:none}
.kx-form input[aria-invalid="true"]{border-color:var(--danger,#ffb4ab)}
.kx-code{font-family:"Medeo Mono",monospace!important;font-variant-numeric:tabular-nums;letter-spacing:.3em;font-size:20px!important}
.kx-submit{display:inline-flex;align-items:center;justify-content:center;justify-self:start;min-height:44px;padding:0 22px;border:0;border-radius:var(--r-pill,999px);background:var(--text,#fcfdff);color:#000;font:inherit;font-size:14px;font-weight:500;line-height:1;cursor:pointer;transition:background-color var(--dur-fast,120ms) var(--ease,ease)}
.kx-submit:hover{background:#e8e9eb}
.kx-submit[disabled]{opacity:.5;cursor:default}
.kx-turnstile{min-height:65px}
.kx-sent{margin:0;font-size:14px;color:var(--text-2,rgba(252,253,255,.86))}
.kx-sent strong{color:var(--text,#fcfdff);font-weight:500}
.kx-links{display:flex;flex-wrap:wrap;gap:16px;font-size:14px}
.kx-link{min-height:0;border-radius:0;justify-self:start;padding:0;border:0;background:none;color:var(--muted,#a1a4a5);font:inherit;font-size:14px;text-decoration:underline;text-decoration-color:var(--border-strong,rgba(255,255,255,.16));text-underline-offset:3px;cursor:pointer}
.kx-link:hover{color:var(--text,#fcfdff)}
.kx-link[disabled]{cursor:default;text-decoration:none}
.kx-auth .auth-status{margin:0;font-size:14px;color:var(--text-2,rgba(252,253,255,.86))}
.kx-auth .auth-status.is-error{color:var(--danger,#ffb4ab)}
.kx-auth .auth-status:empty{display:none}
.kx-fine{margin:0;font-size:13px;color:var(--muted,#a1a4a5)}
@media (prefers-reduced-motion:reduce){.kx-btn,.kx-submit{transition:none}}
`;

function injectStyle() {
  if (document.getElementById('kx-auth-style')) return;
  const style = document.createElement('style');
  style.id = 'kx-auth-style';
  style.textContent = STYLE;
  document.head.append(style);
}

let mountCount = 0;

export function mountAuth(root, options = {}) {
  if (!root || root.dataset.kxMounted === 'yes') return;
  root.dataset.kxMounted = 'yes';
  injectStyle();
  mountCount += 1;
  const id = `kx${mountCount}`;
  root.innerHTML = `
    <div class="kx-auth">
      <div class="kx-providers">
        <button type="button" class="kx-btn" data-kx-provider="google" disabled aria-busy="true">${ICON_GOOGLE}<span>Продолжить с Google</span></button>
        <button type="button" class="kx-btn" data-kx-provider="telegram" disabled aria-busy="true">${ICON_TELEGRAM}<span>Продолжить с Telegram</span></button>
      </div>
      <div class="kx-or">или по почте</div>
      <form class="kx-form kx-email" novalidate>
        <div><label for="${id}-email">Почта</label><input id="${id}-email" name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" required placeholder="name@example.com"></div>
        <div class="kx-turnstile" aria-label="Проверка, что вы не робот"></div>
        <button class="kx-submit" type="submit">Получить код</button>
      </form>
      <form class="kx-form kx-verify" novalidate hidden>
        <p class="kx-sent">Отправили 6 цифр на <strong class="kx-to"></strong>. Письмо идёт до минуты, проверьте «Спам».</p>
        <div><label for="${id}-code">Код из письма</label><input id="${id}-code" class="kx-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="6" required></div>
        <button class="kx-submit" type="submit">Войти</button>
        <div class="kx-links"><button type="button" class="kx-link kx-resend" disabled>Отправить ещё раз</button><button type="button" class="kx-link kx-change">Другая почта</button></div>
      </form>
      <p class="auth-status" role="status" aria-live="polite"></p>
      <p class="kx-fine">Пароль не нужен. Аккаунт создаётся при первом входе.</p>
    </div>`;
  const status = root.querySelector('.auth-status');
  const providers = root.querySelector('.kx-providers');
  const emailForm = root.querySelector('.kx-email');
  const verifyForm = root.querySelector('.kx-verify');
  const emailInput = emailForm.querySelector('input');
  const codeInput = verifyForm.querySelector('input');
  const resend = verifyForm.querySelector('.kx-resend');
  const tsBox = emailForm.querySelector('.kx-turnstile');
  let widgetId = null;
  let tsToken = '';
  let email = '';
  let timer = null;

  function resetTurnstile() {
    tsToken = '';
    if (widgetId != null && window.turnstile) window.turnstile.reset(widgetId);
  }

  function countdown(seconds) {
    clearInterval(timer);
    let left = seconds;
    resend.disabled = true;
    resend.textContent = `Отправить ещё раз через ${left} с`;
    timer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(timer);
        resend.disabled = false;
        resend.textContent = 'Отправить ещё раз';
      } else {
        resend.textContent = `Отправить ещё раз через ${left} с`;
      }
    }, 1000);
  }

  function showEmail() {
    verifyForm.hidden = true;
    emailForm.hidden = false;
    resetTurnstile();
    emailInput.focus();
  }

  emailForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = emailForm.querySelector('.kx-submit');
    try {
      email = validateEmail(emailInput.value);
      emailInput.removeAttribute('aria-invalid');
    } catch (error) {
      emailInput.setAttribute('aria-invalid', 'true');
      setStatus(status, error.message, true);
      emailInput.focus();
      return;
    }
    if (!tsToken) {
      setStatus(status, 'Отметьте галочку «Я не робот» под полем почты.', true);
      return;
    }
    button.disabled = true;
    setStatus(status, 'Отправляем код…');
    try {
      const data = await startEmail(email, tsToken);
      root.querySelector('.kx-to').textContent = email;
      emailForm.hidden = true;
      verifyForm.hidden = false;
      setStatus(status, data.devCode ? `Локальный режим: код ${data.devCode}` : '');
      countdown(data.resendAfter || 60);
      codeInput.value = '';
      codeInput.focus();
    } catch (error) {
      setStatus(status, error.message, true);
    } finally {
      button.disabled = false;
      resetTurnstile();
    }
  });

  verifyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = codeInput.value.replace(/\D/g, '');
    if (code.length !== 6) {
      codeInput.setAttribute('aria-invalid', 'true');
      setStatus(status, 'Введите 6 цифр из письма', true);
      return;
    }
    codeInput.removeAttribute('aria-invalid');
    const button = verifyForm.querySelector('.kx-submit');
    button.disabled = true;
    setStatus(status, 'Проверяем код…');
    try {
      finish(await verifyEmail(email, code));
    } catch (error) {
      setStatus(status, error.message, true);
      if (error.code === 'expired') showEmail();
      button.disabled = false;
    }
  });

  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6);
    if (codeInput.value.length === 6) verifyForm.requestSubmit();
  });
  resend.addEventListener('click', () => {
    setStatus(status, 'Отметьте галочку и нажмите «Получить код» ещё раз.');
    showEmail();
    emailInput.value = email;
  });
  verifyForm.querySelector('.kx-change').addEventListener('click', () => {
    setStatus(status, '');
    showEmail();
    emailInput.select();
  });

  // Кнопки видны сразу; включаются, когда сервер входа ответил.
  const googleBtn = providers.querySelector('[data-kx-provider="google"]');
  const telegramBtn = providers.querySelector('[data-kx-provider="telegram"]');
  loadScript('https://telegram.org/js/telegram-widget.js?22').catch(() => {});
  let loadedConfig = null;
  googleBtn.addEventListener('click', () => loadedConfig && startGoogle(loadedConfig));
  telegramBtn.addEventListener('click', () => loadedConfig && startTelegram(loadedConfig, status));
  if (options.providersOnly) {
    root.querySelectorAll('.kx-or, .kx-email, .kx-verify, .kx-fine').forEach((el) => el.remove());
  }
  authConfig().then((config) => {
    loadedConfig = config;
    for (const [button, ok] of [[googleBtn, config.googleClientId], [telegramBtn, config.telegramBotId]]) {
      button.removeAttribute('aria-busy');
      button.disabled = false;
      if (!ok) {
        button.disabled = true;
        button.title = 'Временно недоступно, войдите по почте';
      }
    }
    if (options.providersOnly) return;
    if (config.turnstileSitekey) {
      loadScript('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit')
        .then(() => {
          widgetId = window.turnstile.render(tsBox, {
            sitekey: config.turnstileSitekey,
            action: 'auth',
            theme: 'dark',
            language: 'ru',
            size: 'flexible',
            callback: (token) => {
              tsToken = token;
              if (status.classList.contains('is-error') && /галочк/.test(status.textContent)) setStatus(status, '');
            },
            'expired-callback': () => {
              tsToken = '';
            },
            'error-callback': () => {
              tsToken = '';
            },
          });
        })
        .catch(() => setStatus(status, 'Проверка на бота не загрузилась. Обновите страницу.', true));
    } else {
      tsBox.hidden = true;
    }
  });
  finishGoogleRedirect(status);
}

/* ---------- Пароль: Supabase или локальный аккаунт (если AUTH_API пуст) ---------- */

function statusFor(form) {
  return form.closest('.gate, .auth-card, .auth-page')?.querySelector('.auth-status')
    || form.querySelector('.auth-status');
}

function bindForm(form, mode) {
  if (!form || form.dataset.authBound === 'yes') return;
  form.dataset.authBound = 'yes';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = statusFor(form);
    const email = form.querySelector('[name="email"]')?.value;
    const password = form.querySelector('[name="password"]')?.value;
    const confirm = form.querySelector('[name="password_confirm"]');
    try {
      if (mode === 'register') {
        await register({
          email,
          password,
          passwordConfirm: confirm ? confirm.value : undefined,
        });
      } else {
        await login({ email, password });
      }
      goStudio(mode);
    } catch (error) {
      if (status) status.textContent = error.message || 'Не удалось войти';
    }
  });
}

function bootApi() {
  // Страницы /login/ и /register/
  const root = document.getElementById('auth-root');
  if (root) {
    document.querySelectorAll('[data-password-only]').forEach((el) => el.remove());
    mountAuth(root);
  }
  // Гейт на лендинге («Начать бесплатно», вставка ссылки): та же форма без паролей
  const gate = document.getElementById('gate');
  if (gate) {
    gate.querySelectorAll('.auth, #gate-email, .auth-status').forEach((el) => el.remove());
    let box = document.getElementById('gate-auth');
    if (!box) {
      box = document.createElement('div');
      box.id = 'gate-auth';
      gate.append(box);
    }
    box.style.marginTop = '24px';
    mountAuth(box);
  }
  // Карточка внизу лендинга: быстрые кнопки Google и Telegram, почта по ссылке «Создать аккаунт»
  document.querySelectorAll('.auth-card').forEach((card) => {
    card.querySelectorAll('[data-provider-note]').forEach((el) => el.remove());
    const auth = card.querySelector('.auth');
    if (!auth || card.querySelector('.kx-quick')) return;
    const quick = document.createElement('div');
    quick.className = 'kx-quick';
    quick.style.cssText = 'flex:1 1 100%;max-width:400px';
    auth.prepend(quick);
    mountAuth(quick, { providersOnly: true });
  });
}

function bootPage() {
  document.documentElement.classList.add('kx-ready');
  if (usesAuthApi()) {
    bootApi();
  } else {
    document.querySelectorAll('[data-api-only]').forEach((el) => el.remove());
    bindForm(document.getElementById('gate-email'), 'register');
    bindForm(document.getElementById('login-form'), 'login');
    bindForm(document.getElementById('register-form'), 'register');
  }
  const gate = document.getElementById('gate');
  const params = new URLSearchParams(window.location.search);
  if (gate && params.get('auth')) {
    gate.hidden = false;
    gate.classList.add('is-open');
    const emailForm = document.getElementById('gate-email');
    if (emailForm && !usesAuthApi()) emailForm.hidden = false;
  }
  if (session() && (document.getElementById('login-form') || document.getElementById('register-form') || document.getElementById('auth-root'))) {
    const status = document.querySelector('.auth-status');
    const who = session().email || session().name;
    if (status && !status.textContent && who) {
      status.textContent = `Вы вошли как ${who}.`;
    }
  }
}

if (typeof window !== 'undefined') {
  window.klypixAuth = { register, login, logout, session, usesSupabase, usesAuthApi, studioPath };
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootPage);
    else bootPage();
  }
}
