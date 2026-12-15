/** Превью YouTube: обложка и название, как в локальной программе.
 *  Обложка — прямая ссылка на i.ytimg.com (без API и CORS), название — наш сервер ссылок:
 *  свой oEmbed YouTube у браузеров закрыл (401), noembed умер вместе с ним. */

export function youtubeId(pageUrl) {
  try {
    const url = new URL(pageUrl);
    const host = url.hostname.replace(/^www\./, '');
    if (host === 'youtu.be') return url.pathname.split('/').filter(Boolean)[0] || null;
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      if (url.pathname === '/watch') return url.searchParams.get('v');
      const match = url.pathname.match(/\/(?:shorts|embed|live)\/([^/?]+)/);
      return match ? match[1] : null;
    }
  } catch {
    return null;
  }
  return null;
}

/** Обложка доступна всегда, название — если сервер ответил. */
export const youtubeThumb = (pageUrl) => {
  const id = youtubeId(pageUrl);
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '';
};

export async function fetchYouTubePreview(pageUrl, { server, token } = {}) {
  if (!youtubeId(pageUrl)) return { error: 'not a youtube link' };
  const thumbnail = youtubeThumb(pageUrl);
  if (!server || !token) return { title: '', author: '', thumbnail };
  try {
    const response = await fetch(`${server}/preview?url=${encodeURIComponent(pageUrl)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.title) return { error: data.error || 'Названия не получилось получить' };
    return { title: data.title, author: data.author || '', thumbnail: data.thumbnail || thumbnail };
  } catch {
    return { error: 'Названия не получилось получить' };
  }
}
