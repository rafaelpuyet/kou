/** Recordings are written while the person speaks, so closing or crashing the app does not lose them. */
let database: Promise<IDBDatabase> | undefined;
let lastPart = 0;

function open(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("kou.voice-drafts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("parts", { keyPath: ["key", "part"] });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("parts", mode);
    const request = run(tx.objectStore("parts"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

const startingWith = (prefix: string) => IDBKeyRange.bound([prefix], [`${prefix}\uffff`]);

export function chatVoiceDraft(chat: string): string {
  return `${chat}\nchat`;
}

export function questionVoiceDraft(chat: string, question: number, step?: number): string {
  return `${chat}\nquestion:${question}:${step ?? ""}`;
}

export function appendVoiceDraft(key: string, samples: Int16Array) {
  lastPart = Math.max(lastPart + 1, Date.now());
  const part = lastPart;
  return transaction("readwrite", (store) => store.put({ key, part, samples }));
}

export async function loadVoiceDraft(key: string): Promise<Int16Array[]> {
  const parts = await transaction<Array<{ samples: Int16Array }>>("readonly", (store) => store.getAll(startingWith(key)));
  return (parts ?? []).map(({ samples }) => samples);
}

/** Removes every draft whose key starts with `prefix`: one recording, a question or a whole chat. */
export function clearVoiceDrafts(prefix: string) {
  return transaction("readwrite", (store) => store.delete(startingWith(prefix)));
}
