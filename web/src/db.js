/** Projects and source videos stay in IndexedDB on this device. Each account only sees its own projects. */

const DB_NAME = 'klypix-studio';
const DB_VERSION = 2;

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
      // Версия 2: у проекта есть владелец (ключ аккаунта из auth.js).
      const projects = request.transaction.objectStore('projects');
      if (!projects.indexNames.contains('owner')) projects.createIndex('owner', 'owner');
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

function requestDone(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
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

export async function listProjects(owner) {
  const db = await openDb();
  const tx = db.transaction('projects', 'readonly');
  const store = tx.objectStore('projects');
  const rows = await requestDone(owner ? store.index('owner').getAll(owner) : store.getAll());
  db.close();
  return rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** Проекты, сохранённые до появления аккаунтов, отходят тому, кто первым открыл студию. */
export async function adoptLegacyProjects(owner) {
  if (!owner) return 0;
  const db = await openDb();
  const tx = db.transaction('projects', 'readwrite');
  const store = tx.objectStore('projects');
  const rows = await requestDone(store.getAll());
  let adopted = 0;
  for (const row of rows) {
    if (row.owner) continue;
    store.put({ ...row, owner });
    adopted += 1;
  }
  await txDone(tx);
  db.close();
  return adopted;
}

export async function loadMedia(id) {
  const db = await openDb();
  const tx = db.transaction('media', 'readonly');
  const blob = await requestDone(tx.objectStore('media').get(id));
  db.close();
  return blob || null;
}

export async function deleteProject(id) {
  const db = await openDb();
  const tx = db.transaction(['projects', 'media'], 'readwrite');
  tx.objectStore('projects').delete(id);
  tx.objectStore('media').delete(id);
  await txDone(tx);
  db.close();
}
