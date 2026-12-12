// Public client config. Leave both empty to use an account stored only in this browser.
// To use Supabase Auth, set the project URL and the anon (public) key. Do not put a service role key here.
// STUDIO_URL: where a signed-in user lands (the release studio app). Empty = /studio/ on this site.
window.KLYPIX_SITE_CONFIG = {
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: '',
  STUDIO_URL: '',
  // Сервер входа (бесплатный Worker klypix-auth): Google, Telegram, код на почту, Turnstile. Пусто: старый вход паролем.
  // Адрес — поддомен klypix.ru: workers.dev у провайдеров в РФ не открывается.
  AUTH_API: 'https://auth.klypix.ru',
  // Запасной сервер для ссылок (бесплатный Cloudflare Worker). Пусто: только расширение и файл.
  LINK_SERVER: 'https://link.klypix.ru',
  // Страница расширения в каталоге Firefox (AMO).
  AMO_URL: 'https://addons.mozilla.org/firefox/addon/klypix/',
  // Страница в каталоге Edge Add-ons. Пусто: кнопка Edge скрыта.
  EDGE_URL: '',
};
