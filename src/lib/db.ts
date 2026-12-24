import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { AppTask, SpeechMode } from "./types";

interface AudioDeskDB extends DBSchema {
  drafts: {
    key: string;
    value: { key: string; page: string; mode?: string; data: Record<string, unknown>; updatedAt: string };
  };
  history: {
    key: string;
    value: AppTask;
    indexes: { "by-created": string };
  };
  prefs: {
    key: string;
    value: { key: string; value: unknown };
  };
}

let dbPromise: Promise<IDBPDatabase<AudioDeskDB>> | null = null;

export function getDb() {
  if (typeof sessionStorage !== "undefined" && sessionStorage.getItem("audiodesk.injectStorageError") === "1") {
    throw new Error("IndexedDB 受控失效");
  }
  if (!dbPromise) {
    dbPromise = openDB<AudioDeskDB>("audiodesk", 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains("drafts")) db.createObjectStore("drafts", { keyPath: "key" });
        if (!db.objectStoreNames.contains("history")) {
          const store = db.createObjectStore("history", { keyPath: "id" });
          store.createIndex("by-created", "createdAt");
        }
        if (!db.objectStoreNames.contains("prefs")) db.createObjectStore("prefs", { keyPath: "key" });
      },
    });
  }
  return dbPromise;
}

export async function saveDraft(page: string, mode: string | undefined, data: Record<string, unknown>) {
  const db = await getDb();
  const key = mode ? `${page}:${mode}` : page;
  await db.put("drafts", { key, page, mode, data, updatedAt: new Date().toISOString() });
}

export async function loadDraft(page: string, mode?: string) {
  const db = await getDb();
  const key = mode ? `${page}:${mode}` : page;
  return db.get("drafts", key);
}

export async function saveHistory(task: AppTask) {
  const db = await getDb();
  await db.put("history", task);
}

export async function deleteHistory(id: string) {
  const db = await getDb();
  await db.delete("history", id);
}

/** 最近的若干条，外加所有收藏：收藏不会因为记录变多而看不见。 */
export async function loadHistory(limit = 600): Promise<AppTask[]> {
  const db = await getDb();
  const all = await db.getAllFromIndex("history", "by-created");
  return all.reverse().filter((task, index) => index < limit || task.favorite);
}

export async function getPref<T>(key: string, fallback: T): Promise<T> {
  const db = await getDb();
  const row = await db.get("prefs", key);
  return (row?.value as T) ?? fallback;
}

export async function setPref(key: string, value: unknown) {
  const db = await getDb();
  await db.put("prefs", { key, value });
}

export function draftKey(page: string, mode?: SpeechMode) {
  return mode ? `${page}:${mode}` : page;
}
