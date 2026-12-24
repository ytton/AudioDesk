export interface TaskWarning {
  /** 一眼能看懂的结论，如「歌词时间线识别失败」 */
  headline: string;
  /** 原因与处理办法；没有更多可说时为空 */
  detail: string;
}

const NOTE = /[（(][^（()）]*[)）]\s*$/;

/** 警告文本统一写成「结论（备注）：原因」，这里拆成标题和详情。 */
export function parseTaskWarning(raw: string): TaskWarning {
  const text = raw.trim();
  const colon = text.indexOf("：");
  const head = colon > 0 ? text.slice(0, colon) : text;
  const headline = head.replace(NOTE, "").trim() || head.trim();
  const note = head.match(NOTE)?.[0].trim().slice(1, -1).trim() ?? "";
  const body = (colon > 0 ? text.slice(colon + 1) : "").trim().replace(/。；?$/, "。");
  return { headline, detail: [note && `${note}。`, body].filter(Boolean).join("") };
}

/** 收起时的一行摘要；完成通知也用它，避免弹出一大段。 */
export function summarizeWarnings(warnings: readonly string[]): string {
  return warnings.map((item) => parseTaskWarning(item).headline).join("、");
}
