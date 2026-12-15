/** Превью YouTube: обложка и название, как в локальной программе. */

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

async function readPreview(response) {
  if (!response.ok) throw new Error(String(response.status));
  const data = await response.json();
  if (data.error) throw new Error(String(data.error));
  return {
    title: data.title || '',
    author: data.author_name || '',
    thumbnail: data.thumbnail_url || '',
  };
}

export async function fetchYouTubePreview(pageUrl) {
  const value = String(pageUrl || '').trim();
  if (!youtubeId(value)) return { error: 'not a youtube link' };
  const watch = `https://www.youtube.com/watch?v=${youtubeId(value)}`;
  try {
    return await readPreview(await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`, { signal: AbortSignal.timeout(8_000) }));
  } catch {
    try {
      return await readPreview(await fetch(`https://noembed.com/embed?url=${encodeURIComponent(watch)}`, { signal: AbortSignal.timeout(8_000) }));
    } catch {
      return { error: 'Обложку получить не удалось: YouTube не отдал oEmbed. Скачивание это не блокирует.' };
    }
  }
}
