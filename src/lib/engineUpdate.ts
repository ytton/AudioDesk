function normPath(p: string) {
  return p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/**
 * 引擎下载目标目录：始终在安装根目录下以 tag-变体 命名创建版本目录；
 * 更新成功切换后由调用方删除安装目录内的旧版本目录，避免累积。
 */
export function pickEngineUpdateDest(installRoot: string, tag?: string, variant?: string) {
  const folder = [tag ?? "latest", variant].filter(Boolean).join("-");
  return `${installRoot.replace(/\\+$/, "")}\\${folder}`;
}

export function sameEnginePath(a: string, b: string) {
  return !!a && !!b && normPath(a) === normPath(b);
}

export function isUnderDir(parent: string, dir: string) {
  const p = normPath(parent);
  const d = normPath(dir);
  return !!p && d !== p && d.startsWith(p + "\\");
}

/** 提取版本号主体（如 "audio-v0.9.1" / "v0.9.2-drama3-base-small" → "0.9.1" / "0.9.2"），用于比较是否已有最新版 */
export function engineVersionKey(v?: string) {
  if (!v) return "";
  const m = v.match(/\d+(?:\.\d+)*/);
  return m ? m[0] : "";
}
