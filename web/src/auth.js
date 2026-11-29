/**
 * Client-side accounts for the static site.
 * Supabase Auth when site-config.js has SUPABASE_URL and SUPABASE_ANON_KEY.
 * Otherwise a local account: the password is hashed with PBKDF2 and kept in localStorage.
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
    if (!data?.email) return null;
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

function bootPage() {
  bindForm(document.getElementById('gate-email'), 'register');
  bindForm(document.getElementById('login-form'), 'login');
  bindForm(document.getElementById('register-form'), 'register');
  const gate = document.getElementById('gate');
  const params = new URLSearchParams(window.location.search);
  if (gate && params.get('auth')) {
    gate.hidden = false;
    gate.classList.add('is-open');
    const emailForm = document.getElementById('gate-email');
    if (emailForm) emailForm.hidden = false;
  }
  if (session() && (document.getElementById('login-form') || document.getElementById('register-form'))) {
    const status = document.querySelector('.auth-status');
    if (status && !status.textContent) {
      status.textContent = `Вы вошли как ${session().email}.`;
    }
  }
}

if (typeof window !== 'undefined') {
  window.klypixAuth = { register, login, logout, session, usesSupabase, studioPath };
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootPage);
    else bootPage();
  }
}
