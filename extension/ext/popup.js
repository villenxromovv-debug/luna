const input = document.getElementById('u');
chrome.tabs?.query({ active: true, currentWindow: true }, (tabs) => {
  const u = tabs?.[0]?.url || '';
  if (/youtube\.com\/(watch|shorts)|youtu\.be\/|tiktok\.com\/.+\/video|vkvideo\.ru|vk\.com\/(video|clip)|instagram\.com\/(reel|p)\//.test(u)) input.value = u;
});
document.getElementById('go').onclick = () => {
  const v = input.value.trim();
  if (!v) return;
  chrome.tabs.create({ url: 'https://klypix.ru/studio/?src=' + encodeURIComponent(v) });
};
