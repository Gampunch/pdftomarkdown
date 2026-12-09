// Salvataggio locale (IndexedDB) dei risultati OCR, per riprendere dopo una chiusura del browser.
// I PDF non vengono mai salvati: solo il testo riconosciuto, nel browser dell'utente.

const DB_NAME = 'pdf2md';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in globalThis)) return reject(new Error('IndexedDB non disponibile'));
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books');
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch(() => null);
  }
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  const db = await open();
  if (!db) return undefined; // modalità senza persistenza
  const t = db.transaction(store, mode);
  const result = await fn(t.objectStore(store));
  await new Promise((resolve, reject) => {
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  return result;
}

export const bookId = (file) => `${file.name}|${file.size}|${file.lastModified}`;

export const saveBookMeta = (id, meta) => tx('books', 'readwrite', (s) => wrap(s.put(meta, id))).catch(() => {});
export const loadBookMeta = (id) => tx('books', 'readonly', (s) => wrap(s.get(id))).catch(() => undefined);

export const savePage = (id, n, data) => tx('pages', 'readwrite', (s) => wrap(s.put(data, `${id}#${String(n).padStart(6, '0')}`))).catch(() => {});

export async function loadPages(id) {
  const range = IDBKeyRange.bound(`${id}#`, `${id}#￿`);
  const out = await tx('pages', 'readonly', async (s) => {
    const [keys, vals] = await Promise.all([wrap(s.getAllKeys(range)), wrap(s.getAll(range))]);
    return keys.map((k, i) => vals[i]);
  }).catch(() => undefined);
  return out ?? [];
}

export async function clearBook(id) {
  const range = IDBKeyRange.bound(`${id}#`, `${id}#￿`);
  await tx('pages', 'readwrite', (s) => wrap(s.delete(range))).catch(() => {});
  await tx('books', 'readwrite', (s) => wrap(s.delete(id))).catch(() => {});
}
