import { useEffect, useRef, useState, type SetStateAction } from "react";
import { loadDraft, saveDraft } from "./db";

const DRAFT_SAVE_DELAY = 250;

export function draftStorageKey(page: string, mode?: string) {
  return mode ? `${page}:${mode}` : page;
}

export function canPersistDraft(ready: boolean, loadedKey: string, page: string, mode?: string) {
  return ready && loadedKey === draftStorageKey(page, mode);
}

export function usePersistedDraft<T extends Record<string, unknown>>(page: string, mode: string | undefined, initial: T) {
  const key = draftStorageKey(page, mode);
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const [state, setState] = useState({ key: "", data: initial, ready: false });
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setError("");
    void loadDraft(page, mode).then((row) => {
      if (!active) return;
      setState({ key, data: { ...initialRef.current, ...row?.data } as T, ready: true });
    }).catch((err) => {
      if (!active) return;
      setState({ key, data: initialRef.current, ready: false });
      setError(`草稿读取失败，当前输入尚未持久保存：${err instanceof Error ? err.message : String(err)}`);
    });
    return () => { active = false; };
  }, [key, page, mode]);
  // 每次按键都写库会拖慢输入；停顿后再写，离开页面或关窗时立即落盘
  const pending = useRef<{ timer: number; write: () => void } | null>(null);
  const flush = useRef(() => {
    const job = pending.current;
    if (!job) return;
    window.clearTimeout(job.timer);
    pending.current = null;
    job.write();
  });
  const mounted = useRef(true);
  useEffect(() => {
    if (!canPersistDraft(state.ready, state.key, page, mode)) return;
    if (pending.current) window.clearTimeout(pending.current.timer);
    const write = () => {
      void saveDraft(page, mode, state.data).then(() => {
        if (mounted.current) setError("");
      }).catch((err) => {
        if (mounted.current) setError(`草稿保存失败，请保留当前页面：${err instanceof Error ? err.message : String(err)}`);
      });
    };
    pending.current = { timer: window.setTimeout(() => flush.current(), DRAFT_SAVE_DELAY), write };
  }, [state, page, mode]);
  useEffect(() => {
    const leave = flush.current;
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", leave);
      leave();
    };
  }, [key]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function setData(value: SetStateAction<T>) {
    setState((prev) => ({ ...prev, data: typeof value === "function" ? (value as (data: T) => T)(prev.data) : value }));
  }
  function patch(partial: Partial<T>) { setData((prev) => ({ ...prev, ...partial })); }
  return { data: state.key === key ? state.data : initialRef.current, setData, patch, ready: state.key === key && state.ready, error };
}
