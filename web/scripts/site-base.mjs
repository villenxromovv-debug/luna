/** Site mount point. '/' is the apex domain; '/luna/' is the GitHub project-pages path. */

export function siteBase(env = process.env) {
  const raw = String(env.SITE_BASE ?? '/').trim();
  if (!raw || raw === '/') return '/';
  const lead = raw.startsWith('/') ? raw : `/${raw}`;
  return lead.endsWith('/') ? lead : `${lead}/`;
}

export function joinBase(base, rel) {
  const clean = String(rel).replace(/^\/+/, '');
  if (base === '/') return `/${clean}`;
  return `${base}${clean}`;
}

export function studioBase(env = process.env) {
  return joinBase(siteBase(env), 'studio/');
}

export function applySiteBase(html, base = siteBase()) {
  const home = base;
  const studio = joinBase(base, 'studio/');
  const login = joinBase(base, 'login/');
  const register = joinBase(base, 'register/');
  const assets = joinBase(base, 'assets/');
  let out = html;
  out = out.replaceAll('href="/login"', `href="${login}"`);
  out = out.replaceAll('href="/register"', `href="${register}"`);
  out = out.replaceAll('action="/register"', `action="${register}"`);
  out = out.replaceAll('src="/assets/', `src="${assets}`);
  out = out.replaceAll('href="/assets/', `href="${assets}`);
  out = out.replace(/href="\/"(?=[\s>])/g, `href="${home}"`);
  const extension = joinBase(base, 'extension/');
  // В подвале ссылки лежат в <li>: «Студия» и «Расширение» получают свои пункты, а не склеиваются с соседним.
  out = out.replaceAll(
    '<li><a href="#result">Что получится</a></li>',
    `<li><a href="${studio}">Студия</a></li>\n          <li><a href="${extension}">Расширение</a></li>\n          <li><a href="#result">Что получится</a></li>`,
  );
  out = out.replace(
    /(?<!<li>)<a href="#result">Что получится<\/a>/g,
    `<a href="${studio}">Студия</a>\n          <a href="#result">Что получится</a>`,
  );
  return out;
}
