// Public client config. Leave both empty to use an account stored only in this browser.
// To use Supabase Auth, set the project URL and the anon (public) key. Do not put a service role key here.
window.KLYPIX_SITE_CONFIG = {
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: '',
  // Сервер входа (бесплатный Worker klypix-auth): Google, Telegram, код на почту, Turnstile. Пусто: старый вход паролем.
  AUTH_API: 'https://klypix-auth.klypixklypixklypix.workers.dev',
  // Запасной сервер для ссылок (бесплатный Cloudflare Worker). Пусто: только расширение и файл.
  LINK_SERVER: 'https://klypix-link.klypixklypixklypix.workers.dev',
  // Страница расширения в каталоге Firefox (AMO).
  AMO_URL: 'https://addons.mozilla.org/firefox/addon/klypix/',
  // Страница в каталоге Edge Add-ons. Пусто: Edge идёт сразу в обучение, как Chrome.
  EDGE_URL: '',
};
