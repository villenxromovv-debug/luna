/** YouTube preview only. The file itself cannot be downloaded without a server. */

function youtubeId(pageUrl) {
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
  if (!value) return { error: 'Вставьте ссылку, если нужно только название и обложка.' };
  if (!youtubeId(value)) {
    return { error: 'Превью без сервера доступно только для YouTube. TikTok, Reels и Twitch здесь не скачиваются — загрузите файл.' };
  }
  const watch = `https://www.youtube.com/watch?v=${youtubeId(value)}`;
  try {
    return await readPreview(await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`));
  } catch {
    try {
      return await readPreview(await fetch(`https://noembed.com/embed?url=${encodeURIComponent(watch)}`));
    } catch {
      return { error: 'Обложку получить не удалось: YouTube не отдаёт oEmbed браузеру. Само видео всё равно нужно загрузить файлом.' };
    }
  }
}
