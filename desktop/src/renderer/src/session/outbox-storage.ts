import type { OutboxItem } from "../store/chat";

// The caption, reply and binary payload must survive or fail together.
let database: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("kou.outbox", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("files", { keyPath: ["chat", "localId"] });
      store.createIndex("chat", "chat");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("files", mode, { durability: "strict" });
    const request = run(tx.objectStore("files"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

export function saveUpload(chat: string, item: OutboxItem) {
  return transaction("readwrite", (store) => store.put({
    chat, localId: item.localId,
    item: { ...item, upload: { ...item.upload, previewUrl: undefined } },
  }));
}

export async function loadUploads(chat: string): Promise<OutboxItem[]> {
  if (typeof indexedDB === "undefined") return [];
  const rows = await transaction("readonly", (store) => store.index("chat").getAll(chat));
  return rows.map((row: { item: OutboxItem }) => row.item);
}

export function removeUpload(chat: string, id: string) {
  return transaction("readwrite", (store) => store.delete([chat, id]));
}
