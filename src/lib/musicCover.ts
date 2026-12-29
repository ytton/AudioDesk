import type { ModelFamily } from "./types";

export const SHEETSAGE2_PACKAGE_ID = "sheetsage2_orig";
export const YUE2_VAE_PACKAGE_ID = "yue2_vae_f16";
/** audio.cpp 没有收到 yue2.model_gguf 时加载的文件 */
export const YUE2_DEFAULT_GGUF = "yue2-3b-q8_0.gguf";

/** 多文件 YuE2（带 sidecars/）按目录加载，需要外置 VAE 和 yue2.model_gguf；单文件 GGUF（如 RS-FTW 4.6B）已内置 VAE 与配置。 */
export function yue2UsesSidecars(pkg: { files: string[] }): boolean {
  return pkg.files.some((file) => file.replace(/\\/g, "/").startsWith("sidecars/"));
}

/** 是否为单文件自包含的 YuE2 主模型 GGUF（如 rs-ftw-4.6b / rs-ftw-4.6b-v2），不含 sidecars 且非 VAE 组件。 */
export function isStandaloneYue2Gguf(pkg: { id: string; format?: string; files: string[] }): boolean {
  return pkg.format === "gguf"
    && !/_vae_[a-z0-9_]+$/.test(pkg.id)
    && pkg.files.length === 1
    && !yue2UsesSidecars(pkg)
    && /\.gguf$/i.test(pkg.files[0]);
}

function lyricLanguage(lyrics: string): string {
  if (/[\u3040-\u30ff]/.test(lyrics)) return "Japanese";
  if (/[\uac00-\ud7af]/.test(lyrics)) return "Korean";
  if (/[\u3400-\u9fff]/.test(lyrics)) return "Mandarin";
  if (/[\u0400-\u04ff]/.test(lyrics)) return "Russian";
  return "English";
}

/** audio.cpp requires a style even though YuE2 Studio accepts lyrics alone. */
export function yue2StylePrompt(style: unknown, lyrics: unknown, instrumental: boolean, cover: boolean): string {
  const explicit = String(style || "").trim();
  if (explicit) return explicit;
  if (instrumental) return "instrumental, contemporary pop, balanced arrangement, melodic, moderate tempo";
  const language = lyricLanguage(String(lyrics || ""));
  return `${language}, ${cover ? "melodic pop cover" : "contemporary pop"}, natural lead vocal, balanced arrangement, moderate tempo`;
}

function routeValues(family?: ModelFamily): string[] {
  return family?.options.request.find((param) => param.name === "route")?.values ?? [];
}

export function supportsMusicCover(family?: ModelFamily): boolean {
  if (!family) return false;
  if (routeValues(family).some((route) => route === "cover" || route === "cover-nofsq")) return true;
  return family.family === "yue2" && family.options.request.some((param) => param.name === "abc" || param.name === "abc_file");
}

export function musicCoverRoute(family?: ModelFamily): string {
  const routes = routeValues(family);
  if (routes.includes("cover")) return "cover";
  if (routes.includes("cover-nofsq")) return "cover-nofsq";
  return supportsMusicCover(family) ? "cover" : "text2music";
}

function decodeBase64Utf8(value: string): string {
  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes).trim();
  } catch {
    return "";
  }
}

export function extractAbcScore(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const result = value as Record<string, unknown>;
  for (const key of ["text", "abc", "score"] as const) {
    const candidate = result[key];
    if (typeof candidate === "string" && /^\s*X\s*:/m.test(candidate)) return candidate.trim();
  }
  if (!Array.isArray(result.artifacts)) return "";
  for (const item of result.artifacts) {
    if (!item || typeof item !== "object") continue;
    const artifact = item as Record<string, unknown>;
    const meta = artifact.meta && typeof artifact.meta === "object" ? artifact.meta as Record<string, unknown> : {};
    const looksLikeScore = /score|abc/i.test(String(artifact.id ?? ""))
      || /abc/i.test(String(meta.mime_type ?? meta.content_type ?? meta.format ?? ""));
    if (!looksLikeScore) continue;
    if (typeof artifact.text === "string" && /^\s*X\s*:/m.test(artifact.text)) return artifact.text.trim();
    if (typeof artifact.payload === "string") {
      if (/^\s*X\s*:/m.test(artifact.payload)) return artifact.payload.trim();
      const decoded = decodeBase64Utf8(artifact.payload);
      if (/^\s*X\s*:/m.test(decoded)) return decoded;
    }
  }
  return "";
}
