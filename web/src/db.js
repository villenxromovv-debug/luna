/** Projects and source videos stay in IndexedDB on this device. */

const DB_NAME = 'klypix-studio';
const DB_VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('projects')) {
        db.createObjectStore('projects', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('media')) {
        db.createObjectStore('media');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB abort'));
  });
}

export async function saveProject(project, blob) {
  const db = await openDb();
  const tx = db.transaction(['projects', 'media'], 'readwrite');
  tx.objectStore('projects').put(project);
  if (blob) tx.objectStore('media').put(blob, project.id);
  await txDone(tx);
  db.close();
}

export async function listProjects() {
  const db = await openDb();
  const tx = db.transaction('projects', 'readonly');
  const request = tx.objectStore('projects').getAll();
  const rows = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function loadMedia(id) {
  const db = await openDb();
  const tx = db.transaction('media', 'readonly');
  const request = tx.objectStore('media').get(id);
  const blob = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return blob;
}

export async function deleteProject(id) {
  const db = await openDb();
  const tx = db.transaction(['projects', 'media'], 'readwrite');
  tx.objectStore('projects').delete(id);
  tx.objectStore('media').delete(id);
  await txDone(tx);
  db.close();
}
