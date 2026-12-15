// Пусто: вся работа идёт в bridge.html (там есть DOM, Blob и fetch с правами расширения).
chrome.runtime.onInstalled.addListener((d) => { if (d.reason === 'install') chrome.tabs.create({ url: 'https://klypix.ru/studio/?ext=installed' }); });
