export interface FaultRecord {
  id: string;
  occurredAt: string;
  lastSeenAt: string;
  source: "frontend" | "native";
  message: string;
  stack?: string;
  details?: string;
  code?: string;
  operation?: string;
  fingerprint: string;
  count: number;
}

type Listener = (open: boolean, current: FaultRecord | null, all: FaultRecord[]) => void;

const MAX = 80;
const records: FaultRecord[] = [];
const listeners = new Set<Listener>();
const dismissed = new Set<string>();
let open = false;
let current: FaultRecord | null = null;

function notify() {
  for (const l of listeners) l(open, current, records.slice());
}

export function fingerprintOf(message: string, stack?: string, code?: string) {
  const line = (stack || "")
    .split("\n")
    .map((s) => s.replace(/https?:\/\/\S+/g, "").replace(/:\d+:\d+/g, ":"))
    .slice(0, 4)
    .join("|");
  return `${code || ""}::${message}::${line}`.slice(0, 240);
}

function stripSecrets(text: string) {
  return text.replace(/(authorization|api[_-]?key|token|password|cookie)\s*[:=]\s*\S.*/gi, "$1=<redacted>");
}

export function reportFault(input: {
  message: string;
  stack?: string;
  details?: string;
  source?: "frontend" | "native";
  code?: string;
  operation?: string;
  forceOpen?: boolean;
}) {
  const fp = fingerprintOf(input.message, input.stack, input.code);
  const now = new Date().toISOString();
  const existing = records.find((r) => r.fingerprint === fp);
  if (existing) {
    existing.count += 1;
    existing.lastSeenAt = now;
    if (input.details) existing.details = stripSecrets(input.details);
    current = existing;
    if (input.forceOpen || !dismissed.has(fp)) open = true;
    notify();
    return existing;
  }
  const rec: FaultRecord = {
    id: crypto.randomUUID(),
    occurredAt: now,
    lastSeenAt: now,
    source: input.source ?? "frontend",
    message: input.message,
    stack: input.stack ? stripSecrets(input.stack) : undefined,
    details: input.details ? stripSecrets(input.details) : undefined,
    code: input.code,
    operation: input.operation,
    fingerprint: fp,
    count: 1,
  };
  records.unshift(rec);
  if (records.length > MAX) records.pop();
  current = rec;
  open = true;
  notify();
  return rec;
}

export function closeFault() {
  if (current) dismissed.add(current.fingerprint);
  open = false;
  notify();
}

export function beginOperation() {
  dismissed.clear();
}

export function subscribeFaults(listener: Listener) {
  listeners.add(listener);
  listener(open, current, records.slice());
  return () => {
    listeners.delete(listener);
  };
}

export function listFaults() {
  return records.slice();
}

export function formatFaultCopy(rec: FaultRecord) {
  return [
    `时间：${rec.occurredAt}`,
    `最近：${rec.lastSeenAt}`,
    `来源：${rec.source}`,
    `原因：${rec.message}`,
    rec.code ? `代码：${rec.code}` : "",
    rec.operation ? `操作：${rec.operation}` : "",
    rec.count > 1 ? `重复：${rec.count} 次` : "",
    rec.details ? `详情：${stripSecrets(rec.details)}` : "",
    rec.stack ? `堆栈：\n${stripSecrets(rec.stack)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function installGlobalFaultHandlers() {
  window.addEventListener("error", (ev) => {
    if (ev.message === "ResizeObserver loop completed with undelivered notifications.") return;
    reportFault({
      message: ev.message || "未捕获的程序错误",
      stack: ev.error instanceof Error ? ev.error.stack : undefined,
      code: "window.error",
    });
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev.reason;
    if (reason && typeof reason === "object" && "category" in reason && reason.category !== "fault") {
      return;
    }
    const err = reason instanceof Error ? reason : new Error(String(reason));
    if (err.name === "AppError") return;
    reportFault({ message: err.message, stack: err.stack, code: "unhandledrejection" });
  });
}

export function _resetFaultsForTest() {
  records.splice(0, records.length);
  dismissed.clear();
  open = false;
  current = null;
}
