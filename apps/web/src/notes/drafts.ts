// Локальный черновик заметки (5.4): несохранённый текст в IndexedDB — переживает перезагрузку и потерю сети.
// Удобство одного устройства, не синхронизация. Нет IndexedDB (приватный режим) — редактор работает без черновиков.
export interface Draft {
  path: string;
  baseHash: string;
  /** Текст версии, от которой начаты правки, — для слияния при восстановлении. */
  baseText: string;
  text: string;
  at: number;
}

let dbp: Promise<IDBDatabase | null> | null = null;
function open(): Promise<IDBDatabase | null> {
  return (dbp ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open('kityz-notes', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('drafts', { keyPath: 'path' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  }));
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  try {
    const db = await open();
    if (!db) return undefined;
    return await new Promise<T | undefined>((resolve) => {
      const t = db.transaction('drafts', mode);
      const req = run(t.objectStore('drafts'));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = t.onabort = () => resolve(undefined);
    });
  } catch {
    return undefined;
  }
}

export const getDraft = (path: string) => tx<Draft | undefined>('readonly', (s) => s.get(path) as IDBRequest<Draft | undefined>).then((d) => d ?? null);
export const putDraft = (d: Draft) => tx('readwrite', (s) => void s.put(d));
export const dropDraft = (path: string) => tx('readwrite', (s) => void s.delete(path));
