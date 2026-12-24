import { createContext, useContext } from "react";
import type { SendTarget } from "./sendTo";
import type { AppTask, PageId } from "./types";

export interface SendPayload {
  path: string;
  title: string;
  /** 音频里实际说了什么，制作音色卡时直接当参考文本 */
  text?: string;
  language?: string;
}

export interface AppActions {
  navigate: (page: PageId) => void;
  reuse: (task: AppTask) => void;
  retry: (task: AppTask) => void;
  sendTo: (target: SendTarget, payload: SendPayload) => void;
}

/** 结果卡片散落在各页深处，用 context 而不是一路透传回调。没有 Provider 时相关按钮不显示。 */
export const AppActionsContext = createContext<AppActions | null>(null);

export function useAppActions() {
  return useContext(AppActionsContext);
}
